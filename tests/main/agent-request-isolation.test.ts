import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { BrowserWindow } from 'electron'
import { AgentBridge } from '../../src/main/agent-bridge'
import type { VcsEngine } from '../../src/main/vcs-engine'
import type { DocumentStore } from '../../src/main/document-store'
import type { RunRegistry, RunScope } from '../../src/main/memory/run-registry'
import { currentRunScope } from '../../src/main/memory/run-context'
import { documentSnapshotHash } from '../../src/main/memory/snapshot'
import { validateAgentDocumentContext } from '../../src/main/agent-document-context'
import { validateAgentChatContext } from '../../src/main/agent-document-context'
import { currentChatRequest } from '../../src/main/chat-request-context'

const harness = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => harness.userData, getAppPath: () => harness.userData, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() }
}))
vi.mock('../../src/main/rust-bridge', () => ({ isRustAvailable: () => false }))
vi.mock('../../src/main/memory/engine-availability', () => ({ memoryEngineAvailability: () => ({ available: true, reason: null, detail: '' }) }))

type Internals = {
  runs: RunRegistry
  gateway: { post: (request: unknown) => Promise<Response> }
  getOrCreateSession: AgentBridge['getOrCreateSession']
}
let bridge: AgentBridge
let internals: Internals
const context = { documentId: 'origin', documentContent: '<p>Original</p>', currentBranch: 'topic', currentFilePath: 'origin.html', protectedDocument: true, sessionId: 'session' }
const response = () => new Response(JSON.stringify({ choices: [{ message: { content: 'Private response', tool_calls: [] } }] }))

beforeEach(() => {
  harness.userData = mkdtempSync(join(tmpdir(), 'lexicon-agent-isolation-'))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  bridge = new AgentBridge({} as VcsEngine, {} as DocumentStore)
  bridge.configure({ endpoint: 'http://localhost:11434/v1/chat/completions', model: 'local' })
  internals = bridge as unknown as Internals
})
afterEach(() => {
  bridge.stopMnesis()
  vi.restoreAllMocks()
  rmSync(harness.userData, { recursive: true, force: true })
})
const registerProbe = (handler: () => Promise<Record<string, unknown>>) => bridge.registerTool({
  name: 'scope_probe', description: 'Scope test', parameters: { type: 'object', properties: {}, required: [] }
}, handler)

describe('explicit agent request isolation', () => {
  it('requires chat request identity and validates additional streaming context', () => {
    expect(() => validateAgentChatContext(context)).toThrow('identity')
    expect(() => validateAgentChatContext({ ...context, requestId: 'chat', streamToDocument: 'true' })).toThrow()
    expect(validateAgentChatContext({ ...context, requestId: 'chat', cursorContext: '', streamToDocument: false })).toMatchObject({ requestId: 'chat', streamToDocument: false })
  })
  it('pins chat event metadata to captured scope instead of shared current-document fields', async () => {
    const send = vi.fn()
    bridge.setMainWindow({ isDestroyed: () => false, webContents: { send } } as unknown as BrowserWindow)
    vi.spyOn(bridge, 'handleChatStream').mockImplementation(async () => {
      expect(currentChatRequest()).toMatchObject({ requestId: 'chat', rootScope: { documentId: 'origin', sessionId: 'session', rendererId: 17 } })
      const emitter = bridge as unknown as { send: (channel: string, data: Record<string, unknown>) => void }
      emitter.send('agent-stream-token', { token: 'Reply', documentId: 'incorrect' })
      emitter.send('agent-tool-apply', { requestId: 'receipt', tool: 'document_insert' })
    })
    await bridge.handleScopedChatStream([], { ...context, requestId: 'chat' }, 17)
    expect(send).toHaveBeenCalledWith('agent-stream-token', expect.objectContaining({ chatRequestId: 'chat', documentId: 'origin', sessionId: 'session', token: 'Reply' }))
    expect(send).toHaveBeenCalledWith('agent-tool-apply', expect.objectContaining({ requestId: 'receipt', chatRequestId: 'chat' }))
    expect(internals.runs.size()).toBe(0)
  })
  it('retains a completed no-tool reply in the chat run session without duplicating the prompt', async () => {
    bridge.setConsent({ retainLocalChatHistory: true })
    const chatContext = { ...context, protectedDocument: false, sessionId: 'chat-session', requestId: 'chat' }
    vi.spyOn(internals.gateway, 'post').mockResolvedValue(new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Retained reply' } }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }
    ))

    await bridge.handleScopedChatStream([{ role: 'user', content: 'Retained prompt' }], chatContext, 17)

    expect(bridge.getSessionMessages('chat-session')).toEqual([
      { role: 'user', content: 'Retained prompt' },
      { role: 'assistant', content: 'Retained reply' }
    ])
  })
  it('keeps a failed scoped prompt without recording an assistant reply', async () => {
    bridge.setConsent({ retainLocalChatHistory: true })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(internals.gateway, 'post').mockRejectedValue(new Error('Provider unavailable'))
    const chatContext = { ...context, protectedDocument: false, sessionId: 'chat-session', requestId: 'chat' }

    await bridge.handleScopedChatStream([{ role: 'user', content: 'Failed prompt' }], chatContext, 17)

    expect(bridge.getSessionMessages('chat-session')).toEqual([{ role: 'user', content: 'Failed prompt' }])
  })
  it('keeps a scoped prompt cancelled before dispatch without duplicating it', async () => {
    bridge.setConsent({ retainLocalChatHistory: true })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const chatContext = { ...context, protectedDocument: false, sessionId: 'chat-session', requestId: 'chat' }
    const pending = bridge.handleScopedChatStream([{ role: 'user', content: 'Cancelled prompt' }], chatContext, 17, () => gate)

    expect(bridge.cancelCompletion('chat', 17)).toBe(true)
    await pending
    release()

    expect(bridge.getSessionMessages('chat-session')).toEqual([{ role: 'user', content: 'Cancelled prompt' }])
  })
  it('owns single-chat graphs and publishes terminal cancellation before releasing the run', async () => {
    const send = vi.fn()
    bridge.setMainWindow({ isDestroyed: () => false, webContents: { send } } as unknown as BrowserWindow)
    let entered!: () => void
    const requested = new Promise<void>(resolve => { entered = resolve })
    vi.spyOn(internals.gateway, 'post').mockImplementation(request => {
      const signal = (request as { signal: AbortSignal }).signal
      entered()
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true })
      })
    })
    const pending = bridge.handleScopedChatStream([{ role: 'user', content: 'Hello' }], { ...context, requestId: 'chat' }, 17)
    await requested
    const created = send.mock.calls.find(([channel]) => channel === 'agent-task-graph-created')![1]
    expect(created).toMatchObject({ documentId: 'origin', runId: expect.any(String) })
    expect(bridge.cancelTaskGraph(created.graphId, 99)).toBe(false)
    expect(bridge.cancelTaskGraph(created.graphId, 17, 'another-document')).toBe(false)
    expect(bridge.cancelTaskGraph(created.graphId, 17)).toBe(true)
    await pending
    const task = bridge.getTaskGraph(created.graphId)[0]
    expect(task).toMatchObject({ status: 'cancelled', completedAt: expect.any(Number) })
    bridge.updateTaskStatus(created.graphId, task.id, 'done', 'Late result')
    expect(task.status).toBe('cancelled')
    expect(send).toHaveBeenCalledWith('agent-task-updated', expect.objectContaining({
      documentId: 'origin', task: expect.objectContaining({ status: 'cancelled' })
    }))
    expect(internals.runs.size()).toBe(0)
    expect((bridge as unknown as { taskGraphRuns: Map<string, unknown> }).taskGraphRuns.size).toBe(0)
  })
  it('releases single-chat graph ownership when context setup fails before provider dispatch', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const setup = bridge as unknown as { buildConversationMessages: (...args: unknown[]) => Promise<never> }
    vi.spyOn(setup, 'buildConversationMessages').mockRejectedValue(new Error('Context setup failed'))
    const post = vi.spyOn(internals.gateway, 'post')
    await bridge.handleScopedChatStream([{ role: 'user', content: 'Hello' }], { ...context, requestId: 'chat' }, 17)
    expect(post).not.toHaveBeenCalled()
    expect(internals.runs.size()).toBe(0)
    const graphs = bridge as unknown as {
      taskGraphRuns: Map<string, unknown>
      taskGraphs: Map<string, Map<string, { status: string }>>
    }
    expect(graphs.taskGraphRuns.size).toBe(0)
    expect([...graphs.taskGraphs.values()][0].values().next().value?.status).toBe('error')
  })
  it('bounds completed single-chat graph retention independently of orchestration', async () => {
    vi.spyOn(internals.gateway, 'post').mockImplementation(async () => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello' } }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }
    ))
    for (let index = 0; index < 35; index++) {
      await bridge.handleScopedChatStream([{ role: 'user', content: 'Hello' }], { ...context, requestId: `chat_${index}` }, 17)
    }
    const graphs = bridge as unknown as { taskGraphRuns: Map<string, unknown>; taskGraphs: Map<string, unknown> }
    expect(graphs.taskGraphs.size).toBe(32)
    expect(graphs.taskGraphRuns.size).toBe(0)
    expect(internals.runs.size()).toBe(0)
  })
  it('registers cancellation before file authorization and refuses dispatch after a tab cancellation', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const dispatch = vi.spyOn(bridge, 'handleChatStream').mockResolvedValue()
    const pending = bridge.handleScopedChatStream([], { ...context, requestId: 'chat' }, 17, () => gate)
    expect(bridge.cancelCompletion('chat', 99)).toBe(false)
    expect(bridge.cancelCompletion('chat', 17)).toBe(true)
    await pending
    release()
    await Promise.resolve()
    await Promise.resolve()
    expect(dispatch).not.toHaveBeenCalled()
    expect(internals.runs.size()).toBe(0)
  })
  it('captures full standalone completion identity and cleans up after failures', async () => {
    const unrelated = internals.runs.begin({ documentId: 'other', rendererId: 99 })
    let scope: RunScope | undefined
    await expect(bridge.executeScopedCompletion({ ...context, requestId: 'request' }, 17, async () => {
      scope = { ...currentRunScope()! }
      throw new Error('completion failed')
    })).rejects.toThrow('completion failed')
    expect(scope).toMatchObject({ runId: 'completion_request', documentId: 'origin', rendererId: 17, branchId: 'topic', protected: true })
    expect(scope!.snapshotHash).toBe(documentSnapshotHash(context.documentContent))
    expect(internals.runs.size()).toBe(1)
    internals.runs.end(unrelated.runId)
  })
  it('cancels only the owned completion, propagates its signal and suppresses late replies', async () => {
    const unrelated = internals.runs.begin({ documentId: 'other', rendererId: 17 })
    let release!: () => void
    let signal: AbortSignal | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      signal = options?.signal as AbortSignal
      await gate
      return response()
    })
    const pending = bridge.executeScopedCompletion({ ...context, requestId: 'request' }, 17, () =>
      bridge.getInlineSuggestion(context.documentContent, 1, 'Original'))
    expect(bridge.cancelCompletion('request', 99)).toBe(false)
    expect(bridge.cancelCompletion('request', 17)).toBe(true)
    expect(signal?.aborted).toBe(true)
    expect(unrelated.signal.aborted).toBe(false)
    release()
    await expect(pending).rejects.toThrow('cancelled')
    expect(bridge.cancelCompletion('request', 17)).toBe(false)
    internals.runs.end(unrelated.runId)
  })
  it('refuses duplicate and excess standalone completion requests', async () => {
    const releases: Array<() => void> = []
    const pending = Array.from({ length: 8 }, (_, index) =>
      bridge.executeScopedCompletion({ ...context, requestId: `request-${index}` }, 17, () =>
        new Promise<void>((resolve) => { releases.push(resolve) })))
    await expect(bridge.executeScopedCompletion({ ...context, requestId: 'request-0' }, 17, async () => '')).rejects.toThrow()
    await expect(bridge.executeScopedCompletion({ ...context, requestId: 'excess' }, 17, async () => '')).rejects.toThrow('Too many')
    releases.forEach((release) => release())
    await Promise.all(pending)
    expect(internals.runs.size()).toBe(0)
  })
  it('releases stalled completions at the deadline and blocks retired work from dispatching', async () => {
    vi.useFakeTimers()
    try {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response())
      let late!: Promise<Response>
      const pending = bridge.executeScopedCompletion({ ...context, requestId: 'stalled' }, 17, async () => {
        late = (async () => {
          await gate
          return internals.gateway.post({ endpoint: 'http://localhost:11434/v1/chat/completions', payload: { messages: [] }, headers: {} })
        })()
        return late
      })
      const rejected = expect(pending).rejects.toThrow('cancelled')
      await vi.advanceTimersByTimeAsync(120000)
      await rejected
      expect(internals.runs.size()).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      const replacement = internals.runs.begin({ runId: 'completion_stalled', documentId: 'replacement', rendererId: 17 })
      release()
      await expect(late).rejects.toThrow('closed run')
      expect(fetch).not.toHaveBeenCalled()
      expect(replacement.signal.aborted).toBe(false)
      internals.runs.end(replacement.runId)
    } finally {
      vi.useRealTimers()
    }
  })
  it('requires a bounded document context while accepting empty document snapshots', () => {
    expect(() => validateAgentDocumentContext(undefined)).toThrow('context is required')
    expect(() => validateAgentDocumentContext({ documentId: 'doc' })).toThrow('snapshot')
    expect(() => validateAgentDocumentContext({ ...context, protectedDocument: 'false' })).toThrow()
    expect(validateAgentDocumentContext({ ...context, documentContent: '' }).documentContent).toBe('')
  })
  it('gives direct tools their own scope instead of borrowing another active chat', async () => {
    const unrelated = internals.runs.begin({ documentId: 'other', rendererId: 99 })
    let scope: RunScope | undefined
    registerProbe(async () => { scope = { ...currentRunScope()! }; return { success: true } })
    bridge.setPermissions({ edit: true })
    await bridge.executeScopedTool('scope_probe', {}, context, 17)
    expect(scope).toMatchObject({
      documentId: 'origin', documentPath: 'origin.html', branchId: 'topic', rendererId: 17,
      protected: true, sessionId: 'session', snapshotHash: documentSnapshotHash(context.documentContent)
    })
    expect(scope!.runId).not.toBe(unrelated.runId)
    expect(internals.runs.size()).toBe(1)
    internals.runs.end(unrelated.runId)
  })
  it('binds direct-tool approvals and cancellation to their initiating renderer', async () => {
    let entered!: () => void
    const requested = new Promise<void>((resolve) => { entered = resolve })
    const send = vi.fn((channel: string) => { if (channel === 'agent:tool-approval-request') entered() })
    bridge.setMainWindow({ isDestroyed: () => false, webContents: { send } } as unknown as BrowserWindow)
    bridge.setPermissions({ edit: false })
    const handler = vi.fn().mockResolvedValue({ success: true })
    registerProbe(handler)
    const execution = bridge.executeScopedTool('scope_probe', {}, context, 17)
    await requested
    expect(send).toHaveBeenCalledWith('agent:tool-approval-request', expect.objectContaining({ documentId: 'origin', runId: expect.any(String) }))
    expect(bridge.resolveToolApproval(true, 99)).toBe(false)
    expect(bridge.abortStream(99)).toBe(0)
    expect(bridge.abortStream(17)).toBe(1)
    expect(await execution).toMatchObject({ error: expect.stringContaining('rejected') })
    expect(handler).not.toHaveBeenCalled()
    expect(internals.runs.size()).toBe(0)
  })
  it('releases direct-tool runs after a handler failure', async () => {
    registerProbe(async () => { throw new Error('handler failed') })
    bridge.setPermissions({ edit: true })
    expect(await bridge.executeScopedTool('scope_probe', {}, context, 17)).toMatchObject({ error: expect.stringContaining('handler failed') })
    expect(internals.runs.size()).toBe(0)
  })
  it('scopes every multi-agent request and keeps protected messages out of retained sessions', async () => {
    bridge.setConsent({ retainLocalChatHistory: true })
    const scopes: RunScope[] = []
    vi.spyOn(internals.gateway, 'post').mockImplementation(async () => {
      scopes.push({ ...currentRunScope()! })
      return response()
    })
    const result = await bridge.runMultiAgent('origin', 'Private request', ['Writer', 'Reviewer'], context, 17)
    expect(result).toHaveLength(2)
    expect(scopes[0]).toMatchObject({ documentId: 'origin', rendererId: 17, protected: true, documentPath: 'origin.html', branchId: 'topic' })
    expect(scopes[1]).toEqual(scopes[0])
    await bridge.flushSessions()
    const stored = readFileSync(join(harness.userData, 'agent-sessions.json'), 'utf8')
    expect(stored).not.toContain('Private request')
    expect(stored).not.toContain('Private response')
    expect(internals.runs.size()).toBe(0)
  })
  it('does not retain a response that arrives after multi-agent cancellation', async () => {
    bridge.setConsent({ retainLocalChatHistory: true })
    let entered!: () => void
    let release!: (value: Response) => void
    const requested = new Promise<void>((resolve) => { entered = resolve })
    const pending = new Promise<Response>((resolve) => { release = resolve })
    vi.spyOn(internals.gateway, 'post').mockImplementation(() => { entered(); return pending })
    const execution = bridge.runMultiAgent('origin', 'Request', ['Writer'], { ...context, protectedDocument: false }, 17)
    await requested
    expect(bridge.abortStream(99)).toBe(0)
    bridge.abortStream(17)
    release(response())
    expect((await execution)[0]).toMatchObject({ content: 'Aborted by user', toolCalls: [] })
    await bridge.flushSessions()
    expect(readFileSync(join(harness.userData, 'agent-sessions.json'), 'utf8')).not.toContain('Private response')
    expect(internals.runs.size()).toBe(0)
  })
  it('cleans up a multi-agent run when setup fails before the provider request', async () => {
    vi.spyOn(internals, 'getOrCreateSession').mockImplementation(() => { throw new Error('setup failed') })
    await expect(bridge.runMultiAgent('origin', 'Request', ['Writer'], context, 17)).rejects.toThrow('setup failed')
    expect(internals.runs.size()).toBe(0)
  })
  it('rejects unknown and duplicate profiles before starting a run', async () => {
    await expect(bridge.runMultiAgent('origin', 'Request', ['Unknown'])).rejects.toThrow('known profiles')
    await expect(bridge.runMultiAgent('origin', 'Request', ['Writer', 'Writer'])).rejects.toThrow('unique')
    expect(internals.runs.size()).toBe(0)
  })
  it('bounds direct-tool concurrency and releases the capacity after completion', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    registerProbe(async () => { await gate; return { success: true } })
    bridge.setPermissions({ edit: true })
    const pending = Array.from({ length: 8 }, () => bridge.executeScopedTool('scope_probe', {}, context, 17))
    await expect(bridge.executeScopedTool('scope_probe', {}, context, 17)).rejects.toThrow('Too many active')
    release()
    await Promise.all(pending)
    expect(internals.runs.size()).toBe(0)
    expect(await bridge.executeScopedTool('scope_probe', {}, context, 17)).toMatchObject({ success: true })
  })
  it('bounds multi-agent concurrency and releases the capacity after completion', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(internals.gateway, 'post').mockImplementation(async () => { await gate; return response() })
    const pending = Array.from({ length: 8 }, () => bridge.runMultiAgent('origin', 'Request', ['Writer'], context, 17))
    await expect(bridge.runMultiAgent('origin', 'Request', ['Writer'], context, 17)).rejects.toThrow('Too many active')
    release()
    await Promise.all(pending)
    expect(internals.runs.size()).toBe(0)
    expect(await bridge.runMultiAgent('origin', 'Request', ['Writer'], context, 17)).toHaveLength(1)
  })
  it('drops events minted after the chat root scope closed', async () => {
    const send = vi.fn()
    bridge.setMainWindow({ isDestroyed: () => false, webContents: { send } } as unknown as BrowserWindow)
    vi.spyOn(bridge, 'handleChatStream').mockImplementation(async () => {
      const identity = currentChatRequest()!
      // Simulate the root run being retired underneath late async work.
      internals.runs.end(identity.rootScope.runId)
      const emitter = bridge as unknown as { send: (channel: string, data: Record<string, unknown>) => void }
      emitter.send('agent-stream-token', { token: 'late' })
    })
    await bridge.handleScopedChatStream([], { ...context, requestId: 'chat' }, 17)
    expect(send).not.toHaveBeenCalledWith('agent-stream-token', expect.anything())
    expect(internals.runs.size()).toBe(0)
  })
  it('tombstones a session deleted mid-chat so the turn is neither retained nor resurrected', async () => {
    const chatContext = { ...context, protectedDocument: false, sessionId: 'chat-session' }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      // The user deletes the session while the provider request is in flight.
      bridge.deleteSession('chat-session')
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'DELETED-SESSION-TURN' } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    })
    await bridge.handleScopedChatStream([{ role: 'user', content: 'hello' }], { ...chatContext, requestId: 'chat' }, 17)
    // No resurrection: the auto-create path must not recreate the deleted key,
    // and the completed turn must not be retained anywhere.
    expect(bridge.listSessions().some((s) => s.id === 'chat-session')).toBe(false)
    expect(bridge.getSessionMessages('chat-session')).toEqual([])
    const sessionsFile = join(harness.userData, 'agent-sessions.json')
    const stored = existsSync(sessionsFile) ? readFileSync(sessionsFile, 'utf8') : ''
    expect(stored).not.toContain('DELETED-SESSION-TURN')
    expect(internals.runs.size()).toBe(0)
    // Once the run drained, the key can be created again.
    expect(bridge.getOrCreateSession('origin', 'Writer').id).toBe('origin:Writer')
  })
  it('merges driver-loaded sessions without clobbering concurrent mutations', async () => {
    let resolveLoad!: (sessions: unknown[]) => void
    const internals2 = bridge as unknown as { sessionDriver: unknown }
    internals2.sessionDriver = {
      loadSessions: () => new Promise((resolve) => { resolveLoad = resolve }),
      writeSessions: async () => {}
    }
    const pending = bridge.loadSessionsFromDriver()
    // Local mutations land while the driver read is in flight.
    bridge.getOrCreateSession('origin', 'Writer')
    bridge.addSessionMessage('origin:Writer', 'user', 'LOCAL-NEWER')
    resolveLoad([{
      id: 'origin:Writer', documentId: 'origin', agentName: 'Writer', systemPrompt: 'stale',
      messages: [{ role: 'user', content: 'STALE' }], createdAt: 1, updatedAt: 1
    }, {
      id: 'origin:Reviewer', documentId: 'origin', agentName: 'Reviewer', systemPrompt: 'p',
      messages: [], createdAt: 1, updatedAt: 1
    }])
    await pending
    expect(bridge.getSessionMessages('origin:Writer').map((m) => m.content)).toEqual(['LOCAL-NEWER'])
    expect(bridge.listSessions('origin').map((s) => s.id).sort()).toEqual(['origin:Reviewer', 'origin:Writer'])
    internals2.sessionDriver = null
  })
  it('rejects unowned graph creation and publishes document-owned graphs without a shared selection slot', () => {
    const graphInternals = bridge as unknown as {
      taskGraphRuns: Map<string, { runId: string; rendererId: number | null }>
    }
    const owner = internals.runs.begin({ documentId: 'origin', rendererId: 17 })
    const task = (id: string, graphId: string) => ({
      id, graphId, parentTaskId: null, agentName: 'Writer', agentRole: 'writer' as const,
      title: 't', prompt: 'p', status: 'pending' as const, dependencies: []
    })
    try {
      graphInternals.taskGraphRuns.set('graph-owned', { runId: owner.runId, rendererId: 17 })
      bridge.createTaskGraph('graph-owned', [task('graph-owned_task_0', 'graph-owned')])
      expect(bridge.getTaskGraph('graph-owned')).toHaveLength(1)
      expect(() => bridge.createTaskGraph('single_a', [task('single_a_main', 'single_a')])).toThrow('live owned run')
      expect(bridge.getTaskGraph('single_a')).toEqual([])
      graphInternals.taskGraphRuns.delete('graph-owned')
      expect(() => bridge.createTaskGraph('single_b', [task('single_b_main', 'single_b')])).toThrow('live owned run')
    } finally {
      graphInternals.taskGraphRuns.delete('graph-owned')
      internals.runs.end(owner.runId)
    }
  })
})
