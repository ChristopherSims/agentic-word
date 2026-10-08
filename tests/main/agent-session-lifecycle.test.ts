/**
 * Agent session lifecycle isolation (agent-session-lifecycle.ts).
 *
 * Offline contract tests: no Electron, no provider traffic. Covers run
 * references/tombstones (delete-during-run), closed-run write drops,
 * retention split, and epoch-based load merges.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { AgentSessionLifecycle } from '../../src/main/agent-session-lifecycle'
import type { AgentSession } from '../../src/shared/types'

const makeSession = (id: string, documentId = id.split(':')[0]): AgentSession => ({
  id,
  documentId,
  agentName: id.split(':')[1] ?? 'Writer',
  systemPrompt: 'prompt',
  messages: [],
  createdAt: 1,
  updatedAt: 1
})

let persisted: AgentSession[][]
let retention: Set<string>
let lifecycle: AgentSessionLifecycle<AgentSession>

beforeEach(() => {
  persisted = []
  retention = new Set()
  lifecycle = new AgentSessionLifecycle<AgentSession>({
    retentionAllowed: (documentId) => !retention.has(documentId),
    persist: (sessions) => persisted.push(sessions.map((s) => ({ ...s, messages: [...s.messages] })))
  })
})

describe('session CRUD and retention', () => {
  it('creates, appends, persists and lists sessions per document', () => {
    const first = lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))
    expect(first?.created).toBe(true)
    expect(lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))?.created).toBe(false)
    expect(lifecycle.addMessage('doc-a:Writer', 'user', 'hello')).toBe(true)
    expect(lifecycle.messages('doc-a:Writer')).toEqual([{ role: 'user', content: 'hello' }])
    expect(lifecycle.list('doc-a')).toHaveLength(1)
    expect(lifecycle.list('doc-b')).toHaveLength(0)
    expect(persisted.at(-1)?.[0].messages).toHaveLength(1)
  })

  it('keeps opted-out documents in the ephemeral buffer only', () => {
    retention.add('doc-p')
    lifecycle.getOrCreate('doc-p', 'Writer', () => makeSession('doc-p:Writer', 'doc-p'))
    lifecycle.addMessage('doc-p:Writer', 'user', 'SECRET')
    expect(lifecycle.messages('doc-p:Writer')).toEqual([{ role: 'user', content: 'SECRET' }])
    expect(JSON.stringify(persisted)).not.toContain('SECRET')
  })

  it('clear empties both buffers; delete removes and persists', () => {
    lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))
    lifecycle.addMessage('doc-a:Writer', 'user', 'one')
    lifecycle.clear('doc-a:Writer')
    expect(lifecycle.messages('doc-a:Writer')).toEqual([])
    expect(lifecycle.delete('doc-a:Writer')).toBe(true)
    expect(lifecycle.has('doc-a:Writer')).toBe(false)
    expect(lifecycle.delete('doc-a:Writer')).toBe(false)
  })
})

describe('run references and tombstones', () => {
  it('delete-during-run tombstones the key until the last reference releases', () => {
    lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))
    lifecycle.acquire('run-1', 'doc-a:Writer')
    lifecycle.acquire('run-2', 'doc-a:Writer')

    expect(lifecycle.delete('doc-a:Writer')).toBe(true)
    expect(lifecycle.has('doc-a:Writer')).toBe(false)
    expect(lifecycle.isClosing('doc-a:Writer')).toBe(true)

    // No resurrection while references drain.
    expect(lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))).toBeNull()
    expect(lifecycle.ensure('doc-a:Writer', () => makeSession('doc-a:Writer'))).toBe(false)
    // Late writes from either still-running run are dropped.
    expect(lifecycle.addMessage('doc-a:Writer', 'assistant', 'late', 'run-1')).toBe(false)
    expect(lifecycle.messages('doc-a:Writer')).toEqual([])

    lifecycle.release('run-1', 'doc-a:Writer')
    expect(lifecycle.isClosing('doc-a:Writer')).toBe(true)
    lifecycle.release('run-2', 'doc-a:Writer')
    expect(lifecycle.isClosing('doc-a:Writer')).toBe(false)

    // After the drain the key can be created again.
    expect(lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))?.created).toBe(true)
  })

  it('drops writes from closed runs and from runs that never held the reference', () => {
    lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))
    lifecycle.acquire('run-1', 'doc-a:Writer')
    // A concurrent run writing to a session it never acquired is dropped.
    expect(lifecycle.addMessage('doc-a:Writer', 'assistant', 'intruder', 'run-2')).toBe(false)
    // The owning run writes normally.
    expect(lifecycle.addMessage('doc-a:Writer', 'user', 'owned', 'run-1')).toBe(true)
    lifecycle.release('run-1', 'doc-a:Writer')
    // A late continuation of the closed run is dropped.
    expect(lifecycle.addMessage('doc-a:Writer', 'assistant', 'after-close', 'run-1')).toBe(false)
    // Unscoped writers (renderer IPC path) are unaffected.
    expect(lifecycle.addMessage('doc-a:Writer', 'user', 'manual')).toBe(true)
    expect(lifecycle.messages('doc-a:Writer').map((m) => m.content)).toEqual(['owned', 'manual'])
  })

  it('release is idempotent and unknown releases are harmless', () => {
    lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))
    lifecycle.acquire('run-1', 'doc-a:Writer')
    lifecycle.release('run-1', 'doc-a:Writer')
    lifecycle.release('run-1', 'doc-a:Writer')
    lifecycle.release('run-2', 'doc-a:Writer')
    expect(lifecycle.isReferenced('doc-a:Writer')).toBe(false)
    expect(lifecycle.addMessage('doc-a:Writer', 'user', 'still-open')).toBe(true)
  })
})

describe('load merge race safety', () => {
  it('an async load resolving after local mutations does not clobber them', () => {
    lifecycle.replaceAll([makeSession('doc-a:Writer')])
    const since = lifecycle.beginLoad()
    // Local mutation lands while the driver read is in flight.
    lifecycle.addMessage('doc-a:Writer', 'user', 'NEWER')
    const stale = makeSession('doc-a:Writer')
    stale.messages.push({ role: 'user', content: 'STALE' })
    lifecycle.applyLoaded([stale, makeSession('doc-b:Writer', 'doc-b')], since)
    expect(lifecycle.messages('doc-a:Writer').map((m) => m.content)).toEqual(['NEWER'])
    // Untouched sessions from the load are adopted.
    expect(lifecycle.has('doc-b:Writer')).toBe(true)
  })

  it('a load never resurrects a tombstoned session', () => {
    lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))
    lifecycle.acquire('run-1', 'doc-a:Writer')
    const since = lifecycle.beginLoad()
    lifecycle.delete('doc-a:Writer')
    lifecycle.applyLoaded([makeSession('doc-a:Writer')], since)
    expect(lifecycle.has('doc-a:Writer')).toBe(false)
    lifecycle.release('run-1', 'doc-a:Writer')
  })

  it('replaceAll resets the store for synchronous startup loads', () => {
    lifecycle.getOrCreate('doc-x', 'Writer', () => makeSession('doc-x:Writer', 'doc-x'))
    lifecycle.replaceAll([makeSession('doc-y:Writer', 'doc-y')])
    expect(lifecycle.has('doc-x:Writer')).toBe(false)
    expect(lifecycle.has('doc-y:Writer')).toBe(true)
  })
})

describe('document-scoped purges', () => {
  it('purges only matching content for one document, both buffers', () => {
    retention.add('doc-p')
    lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))
    lifecycle.addMessage('doc-a:Writer', 'user', 'keep this')
    lifecycle.addMessage('doc-a:Writer', 'user', 'forget SECRET')
    lifecycle.getOrCreate('doc-p', 'Writer', () => makeSession('doc-p:Writer', 'doc-p'))
    lifecycle.addMessage('doc-p:Writer', 'user', 'ephemeral SECRET')
    const removed = lifecycle.purgeMessages('doc-a', (content) => !content.includes('SECRET'))
    expect(removed).toBe(1)
    expect(lifecycle.messages('doc-a:Writer').map((m) => m.content)).toEqual(['keep this'])
    // The other document's ephemeral buffer is untouched.
    expect(lifecycle.messages('doc-p:Writer')).toEqual([{ role: 'user', content: 'ephemeral SECRET' }])
  })

  it('clears every message for a document across both buffers', () => {
    retention.add('doc-p')
    lifecycle.getOrCreate('doc-a', 'Writer', () => makeSession('doc-a:Writer'))
    lifecycle.addMessage('doc-a:Writer', 'user', 'retained')
    lifecycle.getOrCreate('doc-p', 'Writer', () => makeSession('doc-p:Writer', 'doc-p'))
    lifecycle.addMessage('doc-p:Writer', 'user', 'ephemeral')
    expect(lifecycle.clearMessagesForDocument('doc-p')).toBe(1)
    expect(lifecycle.messages('doc-p:Writer')).toEqual([])
    expect(lifecycle.messages('doc-a:Writer')).toEqual([{ role: 'user', content: 'retained' }])
  })
})
