import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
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
})
