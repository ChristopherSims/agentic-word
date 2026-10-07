import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AgentBridge } from '../../src/main/agent-bridge'
import type { VcsEngine } from '../../src/main/vcs-engine'
import type { DocumentStore } from '../../src/main/document-store'
import { currentRunScope } from '../../src/main/memory/run-context'
import type { RunRegistry, RunScope } from '../../src/main/memory/run-registry'
import { documentSnapshotHash } from '../../src/main/memory/snapshot'

const harness = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => harness.userData, getAppPath: () => harness.userData, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value), decryptString: (value: Buffer) => value.toString() }
}))
vi.mock('../../src/main/rust-bridge', () => ({ isRustAvailable: () => false }))
vi.mock('../../src/main/memory/engine-availability', () => ({
  memoryEngineAvailability: () => ({ available: true, reason: null, detail: '' })
}))

type Internals = {
  fetchCompletion: (messages: Array<{ role: string; content: string }>, signal?: AbortSignal) => Promise<string>
  runs: RunRegistry
  taskGraphRuns: Map<string, { runId: string; rendererId: number | null }>
  taskGraphs: Map<string, unknown>
  send: (channel: string, data: Record<string, unknown>) => void
}
let bridge: AgentBridge
let internals: Internals
const plan = JSON.stringify([{ agentName: 'Writer', title: 'Write', prompt: 'Write a response', dependencies: [] }])

beforeEach(() => {
  harness.userData = mkdtempSync(join(tmpdir(), 'lexicon-orchestration-'))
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

describe('orchestration run boundaries', () => {
  it('carries the complete immutable scope through planning and subtasks and cleans up', async () => {
    const scopes: RunScope[] = []
    const send = vi.spyOn(internals, 'send')
    vi.spyOn(internals, 'fetchCompletion').mockImplementation(async () => {
      scopes.push({ ...currentRunScope()! })
      return scopes.length === 1 ? plan : 'Finished'
    })
    const context = { documentContent: '<p>Original</p>', currentFilePath: 'document.html', currentBranch: 'topic', protectedDocument: true, sessionId: 'session' }
    const result = await bridge.orchestrate('document-id', 'Write', context, 17)
    expect(result[0]).toMatchObject({ status: 'done', result: 'Finished' })
    expect(scopes).toHaveLength(2)
    expect(scopes[0]).toMatchObject({
      documentId: 'document-id', documentPath: 'document.html', branchId: 'topic',
      rendererId: 17, protected: true, sessionId: 'session', snapshotHash: documentSnapshotHash(context.documentContent)
    })
    expect(scopes[1]).toEqual(scopes[0])
    expect(send).toHaveBeenCalledWith('agent-task-graph-created', expect.objectContaining({ documentId: 'document-id', runId: scopes[0].runId }))
    expect(internals.runs.size()).toBe(0)
    expect(internals.taskGraphRuns.size).toBe(0)
    expect(currentRunScope()).toBeUndefined()
  })
  it('reports planning failures without retrying as a fabricated writer plan', async () => {
    const complete = vi.spyOn(internals, 'fetchCompletion').mockRejectedValue(new Error('provider unavailable'))
    await expect(bridge.orchestrate('doc', 'Write')).rejects.toThrow('provider unavailable')
    expect(complete).toHaveBeenCalledTimes(1)
    expect(internals.runs.size()).toBe(0)
  })
  it.each([
    [],
    [{ agentName: 'Writer', prompt: 'Write', dependencies: [3] }],
    [{ agentName: 'Unknown', prompt: 'Write', dependencies: [] }],
    [{ agentName: 'Writer', prompt: 'A', dependencies: [1] }, { agentName: 'Reviewer', prompt: 'B', dependencies: [0] }]
  ])('rejects an invalid plan and releases its run', async (...entries) => {
    vi.spyOn(internals, 'fetchCompletion').mockResolvedValue(JSON.stringify(entries))
    await expect(bridge.orchestrate('doc', 'Write')).rejects.toThrow()
    expect(internals.runs.size()).toBe(0)
  })
  it('cancels only the owned graph, not unrelated runs, even if a late completion arrives', async () => {
    const unrelated = internals.runs.begin({ documentId: 'chat', rendererId: 17 })
    let started!: () => void
    let release!: (value: string) => void
    const entered = new Promise<void>((resolve) => { started = resolve })
    const pending = new Promise<string>((resolve) => { release = resolve })
    vi.spyOn(internals, 'fetchCompletion')
      .mockResolvedValueOnce(plan)
      .mockImplementationOnce(() => { started(); return pending })
    const orchestration = bridge.orchestrate('doc', 'Write', undefined, 17)
    await entered
    const graphId = [...internals.taskGraphRuns.keys()][0]
    expect(bridge.cancelTaskGraph(graphId, 99)).toBe(false)
    expect(bridge.cancelTaskGraph(graphId, 17)).toBe(true)
    expect(unrelated.signal.aborted).toBe(false)
    release('Too late')
    expect((await orchestration)[0]).toMatchObject({ status: 'cancelled' })
    expect(internals.runs.size()).toBe(1)
    internals.runs.end(unrelated.runId)
  })
  it('marks blocked dependent tasks as failed rather than leaving them pending forever', async () => {
    vi.spyOn(internals, 'fetchCompletion')
      .mockResolvedValueOnce(JSON.stringify([
        { agentName: 'Writer', prompt: 'A', dependencies: [] },
        { agentName: 'Reviewer', prompt: 'B', dependencies: [0] }
      ]))
      .mockRejectedValueOnce(new Error('task failed'))
    const tasks = await bridge.orchestrate('doc', 'Write')
    expect(tasks.map((task) => task.status)).toEqual(['error', 'error'])
    expect(tasks[1].error).toBe('Dependency did not complete')
    expect(internals.runs.size()).toBe(0)
  })
  it('bounds completed graph retention', async () => {
    vi.spyOn(internals, 'fetchCompletion').mockImplementation(async (messages) =>
      messages[1].content.includes('Decompose this') ? plan : 'Finished')
    for (let index = 0; index < 35; index++) await bridge.orchestrate('doc', 'Write')
    expect(internals.taskGraphs.size).toBe(32)
    expect(internals.taskGraphRuns.size).toBe(0)
    expect(internals.runs.size()).toBe(0)
  })
  it('limits active graphs without leaking a rejected run', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(internals, 'fetchCompletion').mockImplementation(async (messages) => {
      await gate
      return messages[1].content.includes('Decompose this') ? plan : 'Finished'
    })
    const runs = Array.from({ length: 8 }, () => bridge.orchestrate('doc', 'Write'))
    await expect(bridge.orchestrate('doc', 'Write')).rejects.toThrow('Too many active')
    expect(internals.runs.size()).toBe(8)
    release()
    await Promise.all(runs)
    expect(internals.runs.size()).toBe(0)
  })
})
