// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VcsHistorySnapshot } from '../../src/shared/vcs-snapshot'

const storage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear()
})
const { useAppStore } = await import('../../src/renderer/store/app-store')
const { captureVcsDocument, assertVcsDocument, applyVcsContent, applyVcsHistorySnapshot, coordinateVcsContent } = await import('../../src/renderer/utils/vcs-document-scope')
const { requestStandaloneCompletion } = await import('../../src/renderer/utils/standalone-completion')
const { requestChatStream, acceptsChatEvent, finishChatRequest } = await import('../../src/renderer/utils/chat-request')
const snapshot: VcsHistorySnapshot = {
  revision: 'epoch:1', commits: [], branches: [{ name: 'topic', head: '', current: true }],
  currentBranch: 'topic', tags: [{ name: 'tag', commitId: 'id', timestamp: 1 }],
  hooks: { preCommitLint: false, requireCommitMessage: false, protectedBranches: [], commitMessageTemplate: '' },
  protections: [], mergeRequests: [], blame: [], applications: { pending: [], interrupted: [], recent: [] }
}

beforeEach(() => {
  useAppStore.setState({
    editor: null,
    activeTabId: 'origin', currentBranch: 'main', documentContent: '<p>original</p>',
    docTabs: [
      { id: 'origin', documentId: 'origin-id', title: 'Origin', filePath: null, content: '<p>original</p>', isDirty: false },
      { id: 'other', documentId: 'other-id', title: 'Other', filePath: null, content: '<p>other</p>', isDirty: false }
    ]
  })
})

describe('document-bound version-control completions', () => {
  it('acknowledges selected merge/patch/stash content only after a live editor application', async () => {
    let html = '<p>original</p>'
    const setContent = vi.fn((next: string) => { html = next; return true })
    useAppStore.setState({ editor: { getHTML: () => html, getJSON: () => ({ type: 'doc' }),
      commands: { setContent } } as unknown as import('@tiptap/core').Editor })
    const acknowledgeApplication = vi.fn().mockResolvedValue({})
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { vcs: {
      historySnapshot: vi.fn().mockResolvedValue(snapshot), prepareApplication: vi.fn().mockResolvedValue({ id: 'prepared' }),
      acknowledgeApplication, abortApplication: vi.fn().mockResolvedValue({})
    } } })
    const result = await coordinateVcsContent(captureVcsDocument(), 'Merge',
      async () => ({ success: true, content: '<p>merged</p>' }), result => result.content)
    expect(result.success).toBe(true)
    expect(setContent).toHaveBeenCalledWith('<p>merged</p>', { emitUpdate: true })
    expect(acknowledgeApplication).toHaveBeenCalledOnce()
    expect(useAppStore.getState().documentContent).toBe('<p>merged</p>')
  })
  it('aborts a conflict without editor changes and rejects overlapping document applications', async () => {
    const abortApplication = vi.fn().mockResolvedValue({})
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { vcs: {
      historySnapshot: vi.fn().mockResolvedValue(snapshot), prepareApplication: vi.fn().mockResolvedValue({ id: 'prepared' }),
      acknowledgeApplication: vi.fn(), abortApplication
    } } })
    let release!: () => void
    const scope = captureVcsDocument()
    const first = coordinateVcsContent(scope, 'Merge', () => new Promise<{ success: boolean }>(resolve => { release = () => resolve({ success: false }) }), () => undefined)
    await expect(coordinateVcsContent(scope, 'Patch', async () => '<p>patch</p>')).rejects.toThrow('already pending')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    release(); await first
    expect(abortApplication).toHaveBeenCalledWith('prepared', 'No editor replacement was produced')
    expect(useAppStore.getState().documentContent).toBe('<p>original</p>')
  })
  it('keeps new user work and aborts the journal when a backend result is delayed', async () => {
    const abortApplication = vi.fn().mockResolvedValue({})
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { vcs: {
      historySnapshot: vi.fn().mockResolvedValue(snapshot), prepareApplication: vi.fn().mockResolvedValue({ id: 'prepared' }),
      acknowledgeApplication: vi.fn(), abortApplication
    } } })
    let release!: () => void
    const pending = coordinateVcsContent(captureVcsDocument(), 'Cherry-pick', () => new Promise<string>(resolve => { release = () => resolve('<p>old result</p>') }))
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    useAppStore.getState().setDocumentContent('<p>new user work</p>')
    release()
    await expect(pending).rejects.toThrow('not applied')
    expect(useAppStore.getState().documentContent).toBe('<p>new user work</p>')
    expect(abortApplication).toHaveBeenCalledOnce()
  })
  it('routes chat events by nonce/document/session and cancels on tab switch', async () => {
    const cancelCompletion = vi.fn().mockResolvedValue(true)
    const chatStream = vi.fn().mockResolvedValue({ started: true })
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { agent: { cancelCompletion, chatStream } } })
    const state = useAppStore.getState()
    await requestChatStream([], { documentId: state.getActiveDocumentId(), documentContent: state.documentContent })
    const sent = chatStream.mock.calls[0][1]
    const event = { chatRequestId: sent.requestId, documentId: sent.documentId, sessionId: '' }
    expect(acceptsChatEvent(event)).toBe(true)
    expect(acceptsChatEvent({ ...event, chatRequestId: 'other' })).toBe(false)
    expect(acceptsChatEvent({ ...event, sessionId: 'other' })).toBe(false)
    useAppStore.getState().switchDocTab('other')
    expect(acceptsChatEvent(event)).toBe(false)
    expect(cancelCompletion).toHaveBeenCalledWith(sent.requestId)
  })
  it('supersedes a prior chat without accepting its already queued events', async () => {
    const cancelCompletion = vi.fn().mockResolvedValue(true)
    const chatStream = vi.fn().mockResolvedValue({ started: true })
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { agent: { cancelCompletion, chatStream } } })
    const state = useAppStore.getState()
    const context = { documentId: state.getActiveDocumentId(), documentContent: state.documentContent }
    await requestChatStream([], context)
    const old = chatStream.mock.calls[0][1]
    await requestChatStream([], context)
    const next = chatStream.mock.calls[1][1]
    expect(next.requestId).not.toBe(old.requestId)
    expect(cancelCompletion).toHaveBeenCalledWith(old.requestId)
    expect(acceptsChatEvent({ ...old, chatRequestId: old.requestId, sessionId: '' })).toBe(false)
    expect(acceptsChatEvent({ ...next, chatRequestId: next.requestId, sessionId: '' })).toBe(true)
    finishChatRequest()
    expect(acceptsChatEvent({ ...next, chatRequestId: next.requestId, sessionId: '' })).toBe(false)
  })
  it('cancels a standalone completion on tab change and rejects its late response', async () => {
    const cancelCompletion = vi.fn().mockResolvedValue(true)
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { agent: { cancelCompletion } } })
    let resolve!: (result: string) => void
    let requestId = ''
    const pending = requestStandaloneCompletion(ctx => {
      requestId = ctx.requestId!
      expect(ctx.documentId).toBe('origin-id')
      return new Promise<string>((done) => { resolve = done })
    })
    useAppStore.getState().switchDocTab('other')
    expect(cancelCompletion).toHaveBeenCalledWith(requestId)
    resolve('Late reply')
    await expect(pending).rejects.toThrow('not applied')
    const calls = cancelCompletion.mock.calls.length
    useAppStore.getState().switchDocTab('origin')
    expect(cancelCompletion.mock.calls).toHaveLength(calls)
  })
  it('refuses a completion after edits are undone back to the original text', async () => {
    const cancelCompletion = vi.fn().mockResolvedValue(true)
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { agent: { cancelCompletion } } })
    let resolve!: (result: string) => void
    const pending = requestStandaloneCompletion(() => new Promise<string>((done) => { resolve = done }))
    useAppStore.getState().setDocumentContent('intervening')
    useAppStore.getState().setDocumentContent('<p>original</p>')
    resolve('Late reply')
    await expect(pending).rejects.toThrow('Completion cancelled')
    expect(cancelCompletion).toHaveBeenCalledOnce()
  })
  it('cancels a completion when its initiating chat session changes', async () => {
    const cancelCompletion = vi.fn().mockResolvedValue(true)
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { agent: { cancelCompletion } } })
    let resolve!: (result: string) => void
    const pending = requestStandaloneCompletion(() => new Promise<string>((done) => { resolve = done }))
    useAppStore.setState({ agentActiveSessionId: 'another-session' })
    resolve('Late reply')
    await expect(pending).rejects.toThrow('session changed')
    expect(cancelCompletion).toHaveBeenCalledOnce()
  })
  it('propagates typed IPC errors and removes subscriptions on failure', async () => {
    const cancelCompletion = vi.fn().mockResolvedValue(true)
    Object.defineProperty(window, 'wordapp', { configurable: true, value: { agent: { cancelCompletion } } })
    await expect(requestStandaloneCompletion(async () => ({ success: false, error: 'Request denied' } as unknown as string))).rejects.toThrow('Request denied')
    useAppStore.getState().switchDocTab('other')
    expect(cancelCompletion).not.toHaveBeenCalled()
  })
  it('publishes aggregate history with one atomic store update', () => {
    const scope = captureVcsDocument()
    const observed: unknown[] = []
    const unsubscribe = useAppStore.subscribe((state) => observed.push([
      state.currentBranch, state.branches[0]?.name, state.vcsTags[0]?.name, state.vcsHooks.requireCommitMessage
    ]))
    try { applyVcsHistorySnapshot(scope, snapshot, 'history') } finally { unsubscribe() }
    expect(observed).toEqual([['topic', 'topic', 'tag', false]])
  })
  it('rejects aggregate history for another document and blame for intervening edits', () => {
    const scope = captureVcsDocument()
    useAppStore.getState().switchDocTab('other')
    expect(() => applyVcsHistorySnapshot(scope, snapshot, 'history')).toThrow('not applied')
    useAppStore.getState().switchDocTab('origin')
    useAppStore.getState().setDocumentContent('<p>new edit</p>')
    expect(() => applyVcsHistorySnapshot(scope, snapshot, 'blame')).toThrow('not applied')
    expect(useAppStore.getState().documentContent).toBe('<p>new edit</p>')
  })
  it('refuses a delayed replacement after switching documents', () => {
    const scope = captureVcsDocument()
    useAppStore.getState().switchDocTab('other')
    expect(() => applyVcsContent(scope, '<p>old response</p>')).toThrow('not applied')
    expect(useAppStore.getState().documentContent).toBe('<p>other</p>')
    expect(useAppStore.getState().docTabs[0].content).toBe('<p>original</p>')
  })
  it('preserves intervening edits and branch changes', () => {
    const scope = captureVcsDocument()
    useAppStore.getState().setDocumentContent('<p>new edit</p>')
    expect(() => applyVcsContent(scope, '')).toThrow('not applied')
    expect(() => assertVcsDocument(scope, false)).not.toThrow()
    useAppStore.setState({ documentContent: scope.content, currentBranch: 'topic' })
    expect(() => applyVcsContent(scope, '')).toThrow('not applied')
  })
  it('rejects invalid content and changed document identity without changing state', () => {
    const scope = captureVcsDocument()
    expect(() => applyVcsContent(scope, undefined)).toThrow('invalid document content')
    useAppStore.setState({ docTabs: useAppStore.getState().docTabs.map((tab) => tab.id === 'origin' ? { ...tab, documentId: 'replaced-id' } : tab) })
    expect(() => applyVcsContent(scope, '<p>replacement</p>')).toThrow('not applied')
    expect(useAppStore.getState().documentContent).toBe(scope.content)
  })
  it('applies a valid empty document to the matching tab and marks it dirty', () => {
    applyVcsContent(captureVcsDocument(), '')
    expect(useAppStore.getState().documentContent).toBe('')
    expect(useAppStore.getState().docTabs[0]).toMatchObject({ content: '', isDirty: true })
    expect(useAppStore.getState().docTabs[1].content).toBe('<p>other</p>')
  })
})
